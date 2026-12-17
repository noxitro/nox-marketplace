// What the m365 screen asks for: send a question to Microsoft 365 Copilot and read the reply,
// show what would be sent, list the profiles and the files that can be attached, and check
// the window. Nothing here calls the Copilot CLI model except `handOff`, which the user asks
// for with a button: the rest reads the session history, drives the Microsoft 365 Copilot
// window, writes replies to files, and reports to the screen.
//
// A question goes one of two ways:
//
//   plain     the question and the compressed conversation, nothing else (what /m365-raw did)
//   otherwise the same, plus a response profile from m365.json (fixed instructions, an
//             optional JSON answer format) and text files embedded in the prompt
//
// and is sent by one of two methods:
//
//   auto      `ask`: the driver types it into the desktop app and reads the reply. Bringing the
//             window to the front takes the keyboard from whatever the user is doing, so the
//             driver waits for a pause in their typing first (`config.idleMs`); the screen can
//             end that wait early (`sendNow`) or call the question off (`cancel`).
//   manual    `copy`: the prompt goes back to the screen, which puts it on the clipboard; the
//             user sends it in Microsoft 365 Copilot in a browser and brings the reply back
//             (`paste`) or calls it off (`withdraw`). No window is touched: the driver is not
//             called at all.
//
// The two methods talk to different chats, so each keeps its own record of what its chat has
// seen: switching between them never leaves a part of the conversation out of the summary.

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { attachmentBlock, isFile, listTextFiles, readAttachments } from './attachments.mjs'
import { ASK_PREFIX, RAW_ASK_PREFIX, REPLY_PREFIX, composeHistoryFile, composePrompt, extractTurns, planContext } from './history.mjs'
import { SaveError, composeHandoff, saveReply } from './handoff.mjs'
import { normalizeRequest } from './options.mjs'
import { configPaths, instructionBlock, loadProfiles, parseJsonReply } from './profiles.mjs'
import { createStabilityTracker, pickReply } from './reply.mjs'

// The name the attached conversation has in the chat.
const HISTORY_FILE_NAME = 'chat-history.md'
/** Time given to a send that attaches a file (the driver's default is 60 s). */
export const SEND_WITH_FILE_TIMEOUT_MS = 150_000

/** The stages of a question, as the screen shows them. */
export const STAGES = {
  prepare: '準備しています',
  idle: 'キーボードとマウスの操作が止まるのを待っています',
  newchat: '新しいチャットを開いています',
  send: '送信しています',
  wait: '返答を待っています',
  receive: '返答を受信しています',
  manual: 'M365 Copilot で送って、返答を貼ってください',
  done: '返答を受け取りました',
  failed: '送れませんでした',
  cancelled: '取り消しました',
}

const flat = (text) => text.replace(/\s+/g, ' ').trim()

/**
 * Whether `text` is the prompt rather than a reply: the clipboard still holds what was to be
 * sent. A reply that quotes a line of the question is not taken for it.
 */
export function isPrompt(text, prompt) {
  const a = flat(text)
  const b = flat(prompt)
  if (!b) return false
  if (a === b) return true
  return b.length >= 80 && a.includes(b.slice(0, 200))
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** A reason to stop that the user should read as it is. */
export class Stop extends Error {}

/** Stopped because another question is still going; the same request can work later. */
export class Busy extends Stop {}

/**
 * The session's working directory and git root, from the newest event that carries them.
 * Relative file paths and the project m365.json are resolved against these.
 */
export function sessionDirs(events, fallback) {
  for (let i = (events ?? []).length - 1; i >= 0; i--) {
    const data = events[i]?.data ?? {}
    const ctx = data.context ?? data
    if (['session.start', 'session.resume', 'session.context_changed'].includes(events[i].type) && typeof ctx.cwd === 'string')
      return { cwd: ctx.cwd, root: ctx.gitRoot || ctx.cwd }
  }
  return { cwd: fallback, root: fallback }
}

// `@` that starts a word: after a space, the start, or an opening bracket. An e-mail address
// (`a@b.com`) has a letter before its `@`, so it is not taken.
const MENTION_RE = /(^|[\s(\[「『(【])@([^\s@]+)/g
const PATH_CHAR = /[\w./\\~-]/

/**
 * The file an `@word` names: the longest prefix of the word that is a file and ends where a
 * path character does not follow, so `@a.mdを見て` and `@a.md。` find a.md. Returns the
 * prefix, or null.
 */
function mentionTarget(word, base) {
  for (let end = word.length; end > 0; end--) {
    if (end < word.length && PATH_CHAR.test(word[end])) continue
    if (isFile(word.slice(0, end), base)) return word.slice(0, end)
  }
  return null
}

/** `@word` that looks like a path (has a slash or an extension) but names no file. */
const looksLikePath = (word) => /[/\\]|\.[A-Za-z0-9]{1,8}(?![A-Za-z0-9])/.test(word)

/**
 * Files named by `@path` in the question. Returns { files, text, unknown }: `text` is the
 * question with those `@` removed, `unknown` the path-like words that name no file.
 */
function mentions(question, base) {
  const files = []
  const unknown = []
  const text = question.replace(MENTION_RE, (all, lead, word) => {
    const target = mentionTarget(word, base)
    if (target) {
      files.push(target)
      return `${lead}${word}`
    }
    if (looksLikePath(word)) unknown.push(`@${word}`)
    return all
  })
  return { files, text, unknown }
}

/**
 * @param session   the joined session (`log`, `getEvents`, `send`)
 * @param call      driver function from createDriver()
 * @param config    loadConfig() result
 * @param env       environment, for where m365.json is looked for
 * @param cwd       working directory to fall back on when the session reports none
 * @param clock     injectable for tests
 * @param onChange  hears every change to a question's entry (for the screen)
 */
export function createEngine({ session, call, config, env = process.env, cwd = process.cwd(), clock = { now: () => Date.now(), sleep }, onChange = () => {} }) {
  // Plain and profile questions talk to the same Microsoft 365 Copilot chat, so they share
  // what it knows. Kept in memory only: after a restart the next send starts a new chat with
  // the full summary, the safe choice when nobody knows what the window shows.
  const chat = {
    started: false,
    lastSentId: undefined, // newest conversation turn already sent
    instructed: null, // profile whose full instructions this chat has seen
    hwnd: 0, // the window that chat is in
  }
  // The chat in the browser that questions sent by hand go to: another chat than the app's.
  const manualChat = { started: false, lastSentId: undefined, instructed: null }
  // The question sent by hand whose reply has not been brought back: { entry, plan, dir }.
  let manual = null
  // The questions of this session, oldest first, as the screen shows them. In memory only.
  const entries = []
  let seq = 0
  let busy = false
  // Whether the window has ever shown reply elements. From then on the text comparison is
  // never used: before the new element appears it would pass off labels and buttons as the
  // reply, and a new chat starts with no element at all.
  let structured = false
  let structuredFor = 0
  // The window the current question acts on. The first driver call chooses it; the later ones
  // are told to use the same one, so that a question never spreads over two windows with the
  // same title.
  let pinned = 0
  // Files through which the screen ends the wait for a pause (see the driver).
  let control = null

  const GENERATING = 'M365 Copilot が前の返答をまだ生成しています。終わってから送ってください(質問は送っていません。生成中かどうかは、`M365_COPILOT_STOP` に合うボタンがあるかで判断しています)。'

  // `rev` grows with every change, so that the screen can drop a copy older than one it has.
  const changed = (entry) => {
    entry.rev = (entry.rev ?? 0) + 1
    try {
      onChange({ ...entry })
    } catch {}
  }

  // Every request carries every field: the driver script runs in strict mode and may not
  // read a property that is absent.
  const drive = async (action, extra = {}, timeoutMs = undefined, onStage = undefined) => {
    const result = await call(
      {
        action,
        patterns: config.patterns,
        prompt: '',
        wait: false,
        keepVisible: Boolean(config.keepVisible),
        release: false,
        restore: true,
        restoreTo: 0,
        attachFile: '',
        // The driver takes a file of this name that an earlier send left on the prompt off it.
        attachName: HISTORY_FILE_NAME,
        target: pinned,
        idleMs: 0,
        stageFile: '',
        controlFile: '',
        ...extra,
      },
      timeoutMs,
      onStage ? { onStage } : undefined
    )
    if (!pinned && Number.isInteger(result?.hwnd)) pinned = result.hwnd
    return result
  }

  /** The fields that make the driver wait for a pause before it takes the foreground. */
  const idleFields = () => (control ? { idleMs: config.idleMs, stageFile: control.stage, controlFile: control.control } : {})

  /** Move `entry` to `stage`; `idle` reports from the driver switch to and from the pause wait. */
  const stageOf = (entry, stage) => {
    entry.stage = stage
    entry.waitingIdle = false
    changed(entry)
    return (word) => {
      entry.waitingIdle = word === 'waiting'
      changed(entry)
    }
  }

  async function inspect() {
    pinned = 0
    const result = await drive('inspect')
    const facts = []
    if (result.window) {
      facts.push(`返答の要素(M365_COPILOT_REPLY に合うもの): ${result.replies ?? 0} 件`)
      // With a dialog open the page behind it cannot be judged.
      if (result.signature !== undefined && !result.dialog) {
        facts.push(`M365 Copilot の目印(M365_COPILOT_APP_ID に合う要素): ${result.signature ? 'あり' : 'なし(このままでは送信しません)'}`)
      }
      if (result.dialog) facts.push(`開いているダイアログ: ${result.dialog}(アプリで答えるまで送信できません)`)
      if ((result.candidates ?? []).length > 1) {
        facts.push(`タイトルの合うウィンドウが複数あります(このままでは送信しません): ${result.candidates.join('、')}`)
      }
    }
    return {
      window: result.window || '',
      facts,
      windows: result.windows ?? [],
      elements: (result.elements ?? []).map((e) => `${e.type}${e.enabled === false ? ' (無効)' : ''}: ${e.name || '(名前なし)'}`),
    }
  }

  /** Send `prompt` and wait for the reply. Returns { reply, note }; throws Stop when there is none. */
  async function exchange(entry, { prefix, question, prompt, fresh, mode, newestId, onSent, historyFile = '', noLog }) {
    if (!noLog) await session.log(`${prefix} ${question}`, { level: 'info' })

    let note = ''
    // The window to give the foreground back to, when opening the new chat could not.
    let restoreTo = 0
    let focusLost = false
    if (fresh) {
      const opened = await drive('newchat', { wait: true, ...idleFields() }, undefined, stageOf(entry, 'newchat'))
      // The driver presses nothing while a reply is still being written.
      if (opened.generating) throw new Stop(GENERATING)
      // From here the window shows an empty chat, even if the send below fails.
      if (opened.newChat) Object.assign(chat, { started: false, lastSentId: undefined, instructed: null })
      if (opened.focusRestored === false) {
        focusLost = true
        restoreTo = Number.isInteger(opened.previous) ? opened.previous : 0
      }
      if (!opened.newChat) note = '\n\n(新しいチャットのボタンが見つからなかったため、開いていたチャットに続けて送りました)'
    }
    // `release`: undo a "keep on top" left by a run that ended while waiting (the CLI quit).
    // Asked for whatever the setting is now: only what the driver itself raised comes down.
    const before = await drive('snapshot', { wait: true, release: true })
    // The reply that is still being written would show up as the reply to this question.
    if (before.generating) throw new Stop(GENERATING)
    if (!fresh && chat.hwnd && pinned && pinned !== chat.hwnd) {
      // The app was restarted, or another window is the target now: the chat this prompt was
      // written for (a continuation: only what is new, a reminder of the instructions) is not
      // the one on screen.
      Object.assign(chat, { started: false, lastSentId: undefined, instructed: null, hwnd: 0 })
      throw new Stop('M365 Copilot のウィンドウが、前回送ったときと別のものに替わっています(アプリを起動し直した場合など)。続きとしては送れないので、何も送っていません。もう一度送ると、新しいチャットとして会話全体の要約を添えて送ります。')
    }
    // The conversation goes up as a file that exists only for this send.
    let attachDir = ''
    let attachFile = ''
    try {
      if (historyFile) {
        attachDir = await mkdtemp(join(tmpdir(), 'm365-history-'))
        attachFile = join(attachDir, HISTORY_FILE_NAME)
        await writeFile(attachFile, historyFile, 'utf8')
      }
      // With a file the driver waits up to 15 s for the app to list it and 60 s for the upload.
      // The process must not be cut off before its own limits: it would leave the prompt on
      // the clipboard and the app in front, and could miss that the prompt went.
      const sent = await drive(
        'send',
        { prompt, restoreTo, model: config.model, attachFile, ...idleFields() },
        attachFile ? SEND_WITH_FILE_TIMEOUT_MS : undefined,
        stageOf(entry, 'send')
      )
      if (fresh || !chat.started) chat.instructed = null
      chat.started = true
      chat.hwnd = pinned
      // A send without the conversation must not mark the conversation as delivered.
      if (mode !== 'raw') chat.lastSentId = newestId
      onSent?.()
      // The send gives the foreground back itself; it is told where to when the new chat
      // could not. Without that, the app is still in front.
      if (sent.modelAsked && !sent.model) {
        const offered = (sent.modelsAvailable ?? []).filter(Boolean)
        note += offered.length
          ? `\n\n(モデルの一覧に \`${config.model}\` に合うものが無かったため、選ばれているモデルのまま送りました。一覧: ${offered.join(' / ')})`
          : '\n\n(モデルの選択が見つからなかったため、選ばれているモデルのまま送りました)'
      } else if (sent.modelChanged) {
        note += `\n\n(モデル: ${sent.model})`
      }
      if (sent.focusRestored === false || (focusLost && !restoreTo)) {
        note += '\n\n(送信後、元のウィンドウを前面に戻せませんでした。M365 Copilot のウィンドウが前面に残っています)'
      }
      return await receive(entry, before, prompt, note)
    } finally {
      // The send keeps the window on top so that it goes on rendering; put it back, also
      // when the send itself failed part way.
      if (config.keepVisible) await drive('release').catch(() => {})
      if (attachDir) await rm(attachDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  /** Wait for the reply to `prompt`. Returns { reply, note }; throws Stop when there is none. */
  async function receive(entry, before, prompt, note) {
    const done = createStabilityTracker(config.stableMs)
    const deadline = clock.now() + config.timeoutMs
    let reply = ''
    let finished = false
    let misses = 0
    let generating = false
    let sawGenerating = false
    const sentAt = clock.now()
    stageOf(entry, 'wait')
    // What one window showed says nothing about another.
    if (pinned !== structuredFor) {
      structured = false
      structuredFor = pinned
    }
    structured ||= before.replies > 0
    while (clock.now() < deadline) {
      await clock.sleep(config.pollMs)
      // The page is rebuilt while the reply streams, so a single look can fail. Give up
      // only when several in a row do.
      let shot
      try {
        // `restore: false`: a window the user minimised meanwhile is left minimised.
        shot = await drive('snapshot', { restore: false })
        misses = 0
      } catch (error) {
        if (++misses >= 3) throw error
        continue
      }
      if (shot.minimized) {
        throw new Stop('M365 Copilot のウィンドウが最小化されたので、返答の読み取りをやめました(最小化したままでは読めません)。返答は M365 Copilot のウィンドウで確認してください。')
      }
      structured ||= shot.replies > 0
      generating = Boolean(shot.generating)
      sawGenerating ||= generating
      // Right after a send the window can show neither a reply element nor a stop button;
      // the text comparison would take a label for the reply. It is used once generation
      // was seen, or after a while (a version without either).
      const fallback = sawGenerating || clock.now() - sentAt >= config.fallbackGraceMs
      reply = pickReply(before, shot, prompt, { structured, fallback })
      if (done(reply, shot.generating, clock.now())) {
        finished = true
        break
      }
      if (reply && entry.stage !== 'receive') stageOf(entry, 'receive')
    }

    const seconds = Math.round(config.timeoutMs / 1000)
    if (!reply && generating) {
      // The app shows a long answer only once it is complete, so a short limit ends here.
      throw new Stop(`${seconds} 秒待っても M365 Copilot の返答が終わりませんでした。M365 Copilot のウィンドウでは生成が続いています(待つ上限は \`M365_COPILOT_TIMEOUT_SEC\` で変えられます)。`)
    }
    if (!reply) throw new Stop('M365 Copilot から返答を読み取れませんでした。ウィンドウを確認してください(画面の「UI 要素を確認」で見えている要素を確認できます)。')
    if (!finished) note += `\n\n(${seconds} 秒で打ち切りました。返答は途中までの可能性があります)`
    return { reply, note }
  }

  function readProfiles(events) {
    const dirs = sessionDirs(events, cwd)
    return { dirs, ...loadProfiles(configPaths({ env, root: dirs.root })) }
  }

  /** The profiles from m365.json, for the screen's list. */
  async function profiles() {
    const { profiles: all, origins, defaultProfile, sources, problems } = readProfiles(await session.getEvents())
    return {
      defaultProfile: defaultProfile ?? '',
      profiles: Object.keys(all).map((name) => ({
        name,
        description: all[name].description ?? '',
        json: all[name].response?.format === 'json',
        newChat: Boolean(all[name].newChat),
        project: origins[name]?.origin === 'project',
      })),
      sources,
      problems,
    }
  }

  /** Text files in the session's working directory, for the screen's file picker. */
  async function files() {
    const { cwd: base } = sessionDirs(await session.getEvents(), cwd)
    return { base, files: listTextFiles(base) }
  }

  /**
   * Everything a question needs before it can go: the prompt, and how it relates to the chat.
   * Throws Stop when it cannot go (a broken m365.json, a missing file...).
   */
  async function compose(req) {
    const events = await session.getEvents()
    const turns = extractTurns(events)
    const newestId = turns.length ? turns[turns.length - 1].id : undefined
    // What the chat this question goes to has seen.
    const known = req.method === 'manual' ? manualChat : chat

    if (req.plain) {
      const fresh = req.newChat || !known.started
      const mode = req.context === 'none' ? 'raw' : fresh || req.context === 'full' ? 'full' : 'delta'
      const asFile = mode !== 'raw' && req.historyFile
      const plan = planContext(turns, { mode, lastSentId: known.lastSentId, budget: asFile ? config.historyFileBudget : config.budget, question: req.question })
      const historyFile = asFile ? composeHistoryFile(plan) : ''
      const prompt = composePrompt(req.question, plan, [], { attachedAs: historyFile ? HISTORY_FILE_NAME : undefined })
      const head = [fresh ? '新しいチャット' : 'いまのチャット', '指示なし']
      if (plan.summarized) head.push('CLI の要約を使用')
      return { prefix: RAW_ASK_PREFIX, question: req.question, prompt, fresh, mode: plan.mode, newestId, historyFile, head, json: null, files: [] }
    }

    const { dirs, profiles: all, defaultProfile, problems } = readProfiles(events)
    const name = req.profile === undefined ? defaultProfile : req.profile || undefined
    // A broken m365.json stops the send rather than quietly dropping its profiles.
    if (problems.length) throw new Stop(`m365.json に問題があるため送っていません(「指示を付けない」なら送れます):\n${problems.map((p) => `- ${p}`).join('\n')}`)
    if (name && !Object.hasOwn(all, name)) throw new Stop(`プロファイル「${name}」がありません。`)
    const profile = name ? all[name] : undefined

    const named = mentions(req.question, dirs.cwd)
    const text = named.text
    // The same file given twice (picked and named with @) is attached once.
    const seen = new Set()
    const paths = [...req.files, ...named.files].filter((p) => !seen.has(resolve(dirs.cwd, p)) && seen.add(resolve(dirs.cwd, p)))
    const { files, problems: fileProblems } = readAttachments(paths, { base: dirs.cwd, maxChars: config.fileBudget })
    for (const word of named.unknown) fileProblems.push(`${word}: そのファイルはありません`)
    if (fileProblems.length) throw new Stop(`添付できません。何も送っていません。\n${fileProblems.map((p) => `- ${p}`).join('\n')}`)

    const fresh = req.newChat || profile?.newChat || !known.started
    const contextMode = req.context !== 'delta' ? req.context : (profile?.context?.mode ?? 'delta')
    const mode = contextMode === 'none' ? 'raw' : fresh || contextMode === 'full' ? 'full' : 'delta'
    const asFile = mode !== 'raw' && req.historyFile
    const plan = planContext(turns, {
      mode,
      lastSentId: known.lastSentId,
      budget: asFile ? config.historyFileBudget : (profile?.context?.maxChars ?? config.budget),
      question: text,
    })
    const historyFile = asFile ? composeHistoryFile(plan) : ''
    const key = name ? JSON.stringify([name, profile]) : null
    const full = fresh || known.instructed !== key
    // Instructions from another profile are still in this chat; say they no longer hold.
    const replaces = !fresh && known.instructed !== null && known.instructed !== key
    const prompt = composePrompt(text, plan, [instructionBlock(name, profile, { full, replaces }), attachmentBlock(files)], {
      attachedAs: historyFile ? HISTORY_FILE_NAME : undefined,
    })
    const head = [fresh ? '新しいチャット' : 'いまのチャット', name ? `返答の指示 ${name}` : '返答の指示なし']
    if (plan.summarized) head.push('CLI の要約を使用')
    if (files.length) head.push(`添付 ${files.map((f) => f.path).join('、')}`)
    return {
      prefix: ASK_PREFIX,
      question: text,
      prompt,
      fresh,
      mode: plan.mode,
      newestId,
      historyFile,
      head,
      profileName: name ?? '',
      files: files.map((f) => f.path),
      json: profile?.response?.format === 'json' ? profile.response.schema : null,
      onSent: () => (known.instructed = key),
    }
  }

  const BUSY_MANUAL = '手で送る質問の返答をまだ貼っていません。返答を貼るか、取り消してから送ってください。'


  /** What a question would send, without sending it (what --dry did). */
  async function preview(input) {
    const req = normalizeRequest(input)
    if (!req.question) throw new Stop('質問を入力してください。')
    const plan = await compose(req)
    return {
      head: [`${[...plan.prompt].length} 文字`, ...plan.head],
      prompt: plan.prompt,
      historyFile: plan.historyFile ? { name: HISTORY_FILE_NAME, chars: [...plan.historyFile].length, text: plan.historyFile } : null,
    }
  }

  /** The reply as it is shown: JSON profiles get their JSON read out and laid out. */
  function present(got, json) {
    if (!json) return { reply: got.reply, note: got.note.trim() }
    const parsed = parseJsonReply(got.reply, json)
    if (!parsed) return { reply: got.reply, note: `${got.note}\n\n(JSON として読み取れなかったため、そのまま表示しています)`.trim() }
    const missing = parsed.missing.length ? `\n\n(指定した形にない、または欠けているキー: ${parsed.missing.join(', ')})` : ''
    return { reply: `\`\`\`json\n${JSON.stringify(parsed.value, null, 2)}\n\`\`\``, note: `${missing}${got.note}`.trim() }
  }

  /**
   * Start a question. Returns its entry at once; the entry is updated through `onChange` as the
   * question goes, and `done` settles when it is over. Throws Stop when another question is
   * still going or this one is empty.
   */
  function ask(input) {
    const req = normalizeRequest(input)
    if (!req.question) throw new Stop('質問を入力してください。')
    if (busy) throw new Busy(manual ? BUSY_MANUAL : '前の質問の返答を待っています。終わってから送ってください。')
    req.method = 'auto'
    busy = true
    pinned = 0
    const entry = {
      id: ++seq,
      at: clock.now(),
      question: req.question,
      plain: req.plain,
      profile: req.plain ? '' : (req.profile ?? null),
      noLog: req.noLog,
      newChat: false,
      files: [],
      // What was picked on the screen, to give back if the question does not go.
      picked: req.files,
      method: 'auto',
      stage: 'prepare',
      waitingIdle: false,
      reply: '',
      note: '',
      error: '',
      savedTo: '',
      handedOff: false,
      rev: 0,
    }
    entries.push(entry)
    changed(entry)
    const done = (async () => {
      try {
        const dir = await mkdtemp(join(tmpdir(), 'm365-wait-'))
        control = { dir, stage: join(dir, 'stage'), control: join(dir, 'control') }
        await writeFile(control.stage, '', 'utf8')
        await writeFile(control.control, '', 'utf8')
        const plan = await compose(req)
        entry.newChat = Boolean(plan.fresh)
        entry.files = plan.files
        if (!req.plain) entry.profile = plan.profileName
        const got = await exchange(entry, { ...plan, noLog: req.noLog })
        Object.assign(entry, present(got, plan.json))
        // Later summaries read earlier exchanges from the timeline; --no-log keeps it out.
        if (!req.noLog) await session.log(`${REPLY_PREFIX}\n\n${entry.reply}${entry.note ? `\n\n${entry.note}` : ''}`, { level: 'info' })
        entry.stage = 'done'
      } catch (error) {
        if (error?.code === 'cancelled') {
          entry.stage = 'cancelled'
          entry.error = '操作が止まるのを待っている間に取り消しました。何も送っていません。'
        } else {
          entry.stage = 'failed'
          entry.error = error instanceof Stop ? error.message : `送信に失敗しました: ${error?.message ?? error}`
        }
      } finally {
        entry.waitingIdle = false
        busy = false
        if (control) await rm(control.dir, { recursive: true, force: true }).catch(() => {})
        control = null
        changed(entry)
      }
      return entry
    })()
    return { entry: { ...entry }, done }
  }

  /**
   * Prepare a question that the user sends by hand. Returns { entry, prompt }: the screen puts
   * the prompt on the clipboard. The entry waits (stage `manual`) until the reply is pasted
   * (`paste`) or the question is called off (`withdraw`). When the conversation goes as a
   * file, the file is written where the user can pick it in the browser (`entry.attachByHand`).
   * Throws Stop when it cannot be prepared; nothing is left behind then.
   */
  async function copy(input) {
    const req = normalizeRequest(input)
    if (!req.question) throw new Stop('質問を入力してください。')
    if (busy) throw new Busy(manual ? BUSY_MANUAL : '前の質問の返答を待っています。終わってから送ってください。')
    req.method = 'manual'
    busy = true
    let dir = ''
    try {
      const plan = await compose(req)
      const attachByHand = []
      if (plan.historyFile) {
        dir = await mkdtemp(join(tmpdir(), 'm365-manual-'))
        const file = join(dir, HISTORY_FILE_NAME)
        await writeFile(file, plan.historyFile, 'utf8')
        attachByHand.push(file)
      }
      const entry = {
        id: ++seq,
        at: clock.now(),
        question: req.question,
        plain: req.plain,
        profile: req.plain ? '' : plan.profileName,
        noLog: req.noLog,
        newChat: Boolean(plan.fresh),
        files: plan.files,
        picked: req.files,
        method: 'manual',
        // Kept until the reply is back, so that the screen can copy it again.
        prompt: plan.prompt,
        attachByHand,
        stage: 'manual',
        waitingIdle: false,
        reply: '',
        note: '',
        error: '',
        savedTo: '',
        handedOff: false,
        rev: 0,
      }
      entries.push(entry)
      manual = { entry, plan, dir }
      changed(entry)
      return { entry: { ...entry }, prompt: plan.prompt }
    } catch (error) {
      busy = false
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {})
      throw error
    }
  }

  /** The question sent by hand that `id` names, or Stop. */
  const awaiting = (id) => {
    if (!manual || manual.entry.id !== id) throw new Stop('返答を待っている、手で送った質問が見つかりません。画面を開き直してください。')
    return manual
  }

  /** End the question sent by hand: its file goes, and the next question can be asked. */
  async function settle(stage, error = '') {
    const { entry, dir } = manual
    manual = null
    busy = false
    Object.assign(entry, { stage, error, prompt: '', attachByHand: [] })
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {})
    changed(entry)
    return { ...entry }
  }

  /** Take `text` as the reply to the question sent by hand. */
  async function paste({ id, text } = {}) {
    const { entry, plan } = awaiting(id)
    const reply = typeof text === 'string' ? text.trim() : ''
    if (!reply) throw new Stop('返答が空です。M365 Copilot の返答をコピーしてから押してください。')
    if (isPrompt(reply, plan.prompt)) throw new Stop('貼られたのは、M365 Copilot に送る文面です。M365 Copilot の返答をコピーしてから押してください。')
    if (plan.fresh || !manualChat.started) manualChat.instructed = null
    manualChat.started = true
    if (plan.mode !== 'raw') manualChat.lastSentId = plan.newestId
    plan.onSent?.()
    Object.assign(entry, present({ reply, note: '' }, plan.json))
    // Later summaries read earlier exchanges from the timeline; --no-log keeps it out.
    if (!entry.noLog) {
      await session.log(`${plan.prefix} ${plan.question}`, { level: 'info' })
      await session.log(`${REPLY_PREFIX}\n\n${entry.reply}${entry.note ? `\n\n${entry.note}` : ''}`, { level: 'info' })
    }
    return settle('done')
  }

  /** Call off the question sent by hand. */
  async function withdraw({ id } = {}) {
    awaiting(id)
    return settle('cancelled', '取り消しました。M365 Copilot で送っていても、その返答はここには取り込みません。')
  }

  const answered = (id) => {
    const entry = entries.find((e) => e.id === id)
    if (entry?.stage !== 'done') throw new Stop('その返答が見つかりません。画面を開き直してください。')
    return entry
  }

  /** Write a reply to a file in the working folder. { exists: true } when it would overwrite one. */
  async function save({ id, path, overwrite } = {}) {
    const entry = answered(id)
    const { cwd: base } = sessionDirs(await session.getEvents(), cwd)
    try {
      const result = await saveReply({ base, path, reply: entry.reply, overwrite: overwrite === true })
      if (result.saved) {
        entry.savedTo = result.path
        changed(entry)
      }
      return result
    } catch (error) {
      throw error instanceof SaveError ? new Stop(error.message) : error
    }
  }

  /**
   * Send a reply (or the part of it the user kept) to GitHub Copilot as a message of the
   * session. This is the one thing here that uses the Copilot model.
   */
  async function handOff({ id, instruction, text } = {}) {
    const entry = answered(id)
    const body = typeof text === 'string' ? text : entry.reply
    if (!body.trim()) throw new Stop('渡す内容が空です。')
    try {
      await session.send({ prompt: composeHandoff(typeof instruction === 'string' ? instruction : '', body) })
    } catch (error) {
      throw new Stop(`GitHub Copilot に渡せませんでした: ${error?.message ?? error}`)
    }
    entry.handedOff = true
    changed(entry)
    return { ok: true }
  }

  /** Tell the driver to stop waiting for a pause: "now" goes ahead, "cancel" calls it off. */
  async function signal(word) {
    if (!control) return false
    await writeFile(control.control, word, 'utf8').catch(() => {})
    return true
  }

  return {
    ask,
    preview,
    profiles,
    files,
    save,
    handOff,
    inspect: async () => {
      if (busy && !manual) throw new Busy('質問を送っている間は確認できません。')
      return inspect()
    },
    copy,
    paste,
    withdraw,
    sendNow: () => signal('now'),
    cancel: () => signal('cancel'),
    entries: () => entries.map((e) => ({ ...e })),
    busy: () => busy,
  }
}
