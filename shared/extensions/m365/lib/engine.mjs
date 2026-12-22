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
// Bringing the window to the front takes the keyboard from whatever the user is doing, so the
// driver waits for a pause in their typing first (`config.idleMs`); the screen can end that
// wait early (`sendNow`) or call the question off (`cancel`).

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { attachmentBlock, isFile, listTextFiles, readAttachments } from './attachments.mjs'
import { collectDiff as defaultCollectDiff, diffBlock } from './diff.mjs'
import { ASK_PREFIX, RAW_ASK_PREFIX, REPLY_PREFIX, composeHistoryFile, composePrompt, extractTurns, planContext } from './history.mjs'
import { SaveError, composeHandoff, saveReply } from './handoff.mjs'
import { normalizeRequest } from './options.mjs'
import { BUILTIN_DEFAULT, BUILTIN_MODES } from './modes.mjs'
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
  done: '返答を受け取りました',
  failed: '送れませんでした',
  cancelled: '取り消しました',
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** A reason to stop that the user should read as it is. */
export class Stop extends Error {}

/** Stopped because another question is still going; the same request can work later. */
export class Busy extends Stop {}

/** What the driver's refusals mean to the user. Nothing is answered or pressed for them. */
const HUMAN_CHECK = (what) =>
  `M365 Copilot のウィンドウに、人の操作を確かめる画面が出ています(${what})。送信を止めました。この拡張は、この確認に答えたり通したりしません。M365 Copilot のアプリで確認を済ませてから、もう一度送ってください。`
const DIALOG = (what) => `M365 Copilot のウィンドウにダイアログが開いています(${what})。送信を止めました。アプリでダイアログに答えてから、もう一度送ってください。`
/** The same, seen after the prompt went: the reply is no longer read. */
const HUMAN_CHECK_AFTER = (what) =>
  `返答を待つ間に、M365 Copilot のウィンドウに人の操作を確かめる画面が出たため、返答の読み取りをやめました(${what})。この拡張は、この確認に答えたり通したりしません。質問は送信済みです。返答は M365 Copilot のアプリで確かめてください。`
const DIALOG_AFTER = (what) =>
  `返答を待つ間に、M365 Copilot のウィンドウにダイアログが開いたため、返答の読み取りをやめました(${what})。質問は送信済みです。アプリでダイアログに答え、返答はアプリで確かめてください。`

/** The driver's error, with the reason it stopped for the user to read when it is one of those. */
function explain(error) {
  if (error?.code === 'human_check') return new Stop(HUMAN_CHECK(error.message.match(/\((.*)\)/)?.[1] ?? '確認の画面'))
  if (error?.code === 'dialog_open') return new Stop(DIALOG(error.message.match(/\((.*)\)/)?.[1] ?? '名前のないダイアログ'))
  return error
}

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
export function createEngine({
  session,
  call,
  config,
  env = process.env,
  cwd = process.cwd(),
  clock = { now: () => Date.now(), sleep },
  onChange = () => {},
  collectDiff = defaultCollectDiff,
}) {
  // Plain and profile questions talk to the same Microsoft 365 Copilot chat, so they share
  // what it knows. Kept in memory only: after a restart the next send starts a new chat with
  // the full summary, the safe choice when nobody knows what the window shows.
  const chat = {
    started: false,
    informed: false, // whether the conversation has gone to this chat at all
    lastSentId: undefined, // newest conversation turn already sent
    instructed: null, // profile whose full instructions this chat has seen
    hwnd: 0, // the window that chat is in
  }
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
      if (result.blocked) facts.push(`人の操作を確かめる画面: ${result.blocked}(アプリで確認を済ませるまで送信しません。M365_COPILOT_BLOCK に合った名前です)`)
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
      if (opened.newChat) Object.assign(chat, { started: false, informed: false, lastSentId: undefined, instructed: null })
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
    if (chat.hwnd && pinned && pinned !== chat.hwnd) {
      // The app was restarted, or another window is the target now: the chat this prompt was
      // written for (a continuation: only what is new, a reminder of the instructions) is not
      // the one on screen.
      Object.assign(chat, { started: false, informed: false, lastSentId: undefined, instructed: null, hwnd: 0 })
      // One written for a new chat holds everything it needs, wherever it goes.
      if (!fresh) throw new Stop('M365 Copilot のウィンドウが、前回送ったときと別のものに替わっています(アプリを起動し直した場合など)。続きとしては送れないので、何も送っていません。もう一度送ると、新しいチャットとして会話全体の要約を添えて送ります。')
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
      if (mode !== 'raw') Object.assign(chat, { informed: true, lastSentId: newestId })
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
      // The prompt has gone; what the window asks for now is for the person to answer.
      if (shot.blocked) throw new Stop(HUMAN_CHECK_AFTER(shot.blocked))
      if (shot.dialog) throw new Stop(DIALOG_AFTER(shot.dialog))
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
    return { dirs, ...loadProfiles(configPaths({ env, root: dirs.root }), undefined, { builtins: BUILTIN_MODES, builtinDefault: BUILTIN_DEFAULT }) }
  }

  /**
   * planContext()'s mode for a choice of CONTEXT_MODES. "Only what is new" makes sense once the
   * chat has been given the conversation; until then all of it goes.
   */
  const contextFor = (choice, fresh) => (choice === 'none' ? 'raw' : fresh || choice === 'full' || !chat.informed ? 'full' : 'delta')

  /** How much of the conversation goes with a question. */
  const historyInfo = (plan, historyFile) => ({
    on: plan.mode !== 'raw',
    mode: plan.mode,
    turns: plan.kept,
    omitted: plan.omitted,
    chars: [...plan.context].length,
    summarized: plan.summarized,
    asFile: Boolean(historyFile),
  })

  /** How much of the changes goes with a question. */
  const diffInfo = (on, diff) => {
    if (!on) return { on: false }
    if (!diff?.available) return { on: true, available: false, reason: diff?.reason ?? '' }
    return {
      on: true,
      available: true,
      files: diff.files.length,
      chars: diff.chars,
      totalChars: diff.totalChars,
      atLeast: Boolean(diff.atLeast),
      truncated: diff.truncated,
      omitted: diff.omitted.length,
      held: diff.held,
    }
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
        builtin: origins[name]?.origin === 'builtin',
        // What goes with it unless the screen says otherwise, and what an empty box asks.
        diff: Boolean(all[name].attach?.diff),
        question: all[name].question ?? '',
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
  async function compose(req, { forInfo = false } = {}) {
    const events = await session.getEvents()
    const turns = extractTurns(events)
    const newestId = turns.length ? turns[turns.length - 1].id : undefined

    if (req.plain) {
      const fresh = req.newChat || !chat.started
      const mode = contextFor(req.context, fresh)
      const asFile = mode !== 'raw' && req.historyFile
      const plan = planContext(turns, { mode, lastSentId: chat.lastSentId, budget: asFile ? config.historyFileBudget : config.budget, question: req.question })
      const historyFile = asFile ? composeHistoryFile(plan) : ''
      const prompt = composePrompt(req.question, plan, [], { attachedAs: historyFile ? HISTORY_FILE_NAME : undefined })
      const head = [fresh ? '新しいチャット' : 'いまのチャット', '指示なし']
      if (plan.summarized) head.push('CLI の要約を使用')
      const attach = { history: historyInfo(plan, historyFile), diff: { on: false, fixed: true } }
      return { prefix: RAW_ASK_PREFIX, question: req.question, prompt, fresh, mode: plan.mode, newestId, historyFile, head, json: null, files: [], attach, problem: '' }
    }

    const { dirs, profiles: all, defaultProfile, problems } = readProfiles(events)
    const name = req.profile === undefined ? defaultProfile : req.profile || undefined
    // A broken m365.json stops the send rather than quietly dropping its profiles.
    if (problems.length) throw new Stop(`m365.json に問題があるため送っていません(「指示を付けない」なら送れます):\n${problems.map((p) => `- ${p}`).join('\n')}`)
    if (name && !Object.hasOwn(all, name)) throw new Stop(`プロファイル「${name}」がありません。`)
    const profile = name ? all[name] : undefined

    const named = mentions(req.question, dirs.cwd)
    // An empty box asks the mode's own question (a review, a summary).
    const text = named.text || profile?.question?.trim() || ''
    // What goes with a question can be shown before one is written.
    if (!text && !forInfo) throw new Stop('質問を入力してください。')
    // The same file given twice (picked and named with @) is attached once.
    const seen = new Set()
    const paths = [...req.files, ...named.files].filter((p) => !seen.has(resolve(dirs.cwd, p)) && seen.add(resolve(dirs.cwd, p)))
    const { files, problems: fileProblems } = readAttachments(paths, { base: dirs.cwd, maxChars: config.fileBudget })
    for (const word of named.unknown) fileProblems.push(`${word}: そのファイルはありません`)
    if (fileProblems.length && !forInfo) throw new Stop(`添付できません。何も送っていません。\n${fileProblems.map((p) => `- ${p}`).join('\n')}`)

    const fresh = req.newChat || profile?.newChat || !chat.started
    const asked = req.context !== 'delta' ? req.context : (profile?.context?.mode ?? 'delta')
    // Put back on the screen, the conversation goes although the profile leaves it out.
    const mode = contextFor(asked === 'none' && req.context !== 'none' && req.history ? 'delta' : asked, fresh)
    const asFile = mode !== 'raw' && req.historyFile
    const plan = planContext(turns, {
      mode,
      lastSentId: chat.lastSentId,
      budget: asFile ? config.historyFileBudget : (profile?.context?.maxChars ?? config.budget),
      question: text,
    })
    const historyFile = asFile ? composeHistoryFile(plan) : ''
    // The changes in the working folder, when the mode takes them and the screen did not take
    // them off.
    const wantDiff = req.diff ?? Boolean(profile?.attach?.diff)
    const diff = wantDiff ? await collectDiff(dirs.cwd, { maxChars: config.diffBudget }) : null
    const key = name ? JSON.stringify([name, profile]) : null
    const full = fresh || chat.instructed !== key
    // Instructions from another profile are still in this chat; say they no longer hold.
    const replaces = !fresh && chat.instructed !== null && chat.instructed !== key
    const prompt = composePrompt(text, plan, [instructionBlock(name, profile, { full, replaces }), attachmentBlock(files), diffBlock(diff)], {
      attachedAs: historyFile ? HISTORY_FILE_NAME : undefined,
    })
    const head = [fresh ? '新しいチャット' : 'いまのチャット', name ? `モード ${name}` : '指示なし']
    if (plan.summarized) head.push('CLI の要約を使用')
    if (files.length) head.push(`添付 ${files.map((f) => f.path).join('、')}`)
    if (diff?.available && diff.files.length) head.push(`変更 ${diff.files.length} ファイル${diff.truncated ? '(切り詰め)' : ''}`)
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
      // Shown on the screen while the question is written; a send stops on it (above).
      problem: fileProblems.length ? `添付できません: ${fileProblems.join('、')}` : '',
      onSent: () => (chat.instructed = key),
      attach: { history: historyInfo(plan, historyFile), diff: diffInfo(wantDiff, diff) },
    }
  }

  /**
   * What would go with a question as it stands, for the screen to show by the question box:
   * how much of the conversation and of the changes, and whether either was cut short.
   */
  async function attachments(input) {
    const req = normalizeRequest(input)
    try {
      const plan = await compose(req, { forInfo: true })
      return { ...plan.attach, question: plan.question, chars: [...plan.prompt].length, problem: plan.problem }
    } catch (error) {
      if (!(error instanceof Stop)) throw error
      return { history: null, diff: null, question: '', chars: 0, problem: error.message }
    }
  }

  /** What a question would send, without sending it (what --dry did). */
  async function preview(input) {
    const req = normalizeRequest(input)
    if (!req.question && req.plain) throw new Stop('質問を入力してください。')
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
    // Without instructions there is no mode, and so no question of its own.
    if (!req.question && req.plain) throw new Stop('質問を入力してください。')
    if (busy) throw new Busy('前の質問の返答を待っています。終わってから送ってください。')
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
      attach: null,
      // As it was asked on the screen, to give back if the question does not go: `question` and
      // `newChat` above change to what is really sent (an `@path` loses its `@`, for one).
      typed: req.question,
      picked: req.files,
      wantedNewChat: req.newChat,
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
        entry.question = plan.question
        entry.newChat = Boolean(plan.fresh)
        entry.files = plan.files
        entry.attach = plan.attach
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
          const why = explain(error)
          entry.stage = 'failed'
          entry.error = why instanceof Stop ? why.message : `送信に失敗しました: ${why?.message ?? why}`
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
    attachments,
    profiles,
    files,
    save,
    handOff,
    inspect: async () => {
      if (busy) throw new Busy('質問を送っている間は確認できません。')
      return inspect()
    },
    sendNow: () => signal('now'),
    cancel: () => signal('cancel'),
    entries: () => entries.map((e) => ({ ...e })),
    busy: () => busy,
  }
}
