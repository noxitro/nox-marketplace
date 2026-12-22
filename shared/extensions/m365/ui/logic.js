// What the m365 screen decides without looking at the page, kept apart from app.js so that it
// can be tested.

/** The value of the profile choice that leaves the profile to m365.json. */
export const DEFAULT_PROFILE = '\u0000default'

/** `files` with the path still in the attach box, if there is one. */
export function withPending(files, typed) {
  const path = String(typed ?? '').trim()
  return path && !files.includes(path) ? [...files, path] : files.slice()
}

/**
 * The settings in effect that differ from the built-in defaults, as { id, label } chips. They
 * stay set while the menu that holds them is closed, so the page shows them by the question.
 * Whether the conversation goes at all is shown with what goes (attachLines), not here.
 */
export function settingChips({ newChat, plain, noLog, context, historyFile }) {
  const chips = []
  if (newChat) chips.push({ id: 'new-chat', label: '次は新しいチャット' })
  if (plain) chips.push({ id: 'plain', label: '指示を付けない' })
  if (noLog) chips.push({ id: 'no-log', label: '記録に残さない' })
  if (context === 'full') chips.push({ id: 'context', label: '会話の全体を添える' })
  // Without a conversation there is no file either.
  if (historyFile && context !== 'none') chips.push({ id: 'history-file', label: '会話をファイルで添付' })
  return chips
}

/**
 * The modes to choose from, in the order the extension lists them, as { value, label, title,
 * question, diff }. The default one is marked; "none" comes last. Without a default, "none" is
 * the default.
 */
export function modeOptions({ defaultProfile, profiles }) {
  const option = (p, isDefault) => {
    const tags = [p.json ? 'JSON' : '', p.newChat ? '毎回新しいチャット' : '', p.project ? 'リポジトリ' : ''].filter(Boolean)
    return {
      value: isDefault ? DEFAULT_PROFILE : p.name,
      label: tags.length ? `${p.name}(${tags.join('・')})` : p.name,
      title: [p.description || '', isDefault ? '(既定)' : ''].filter(Boolean).join(' '),
      question: p.question || '',
      diff: Boolean(p.diff),
    }
  }
  const byDefault = profiles.find((p) => p.name === defaultProfile)
  const none = { value: '', label: '指示なし', title: '定型の指示を付けずに、質問と会話を送ります', question: '', diff: false }
  const list = profiles.map((p) => option(p, p === byDefault))
  if (byDefault) return [...list, none]
  // A default that names no profile stays a choice of its own: sending with it says what is wrong.
  if (defaultProfile) return [{ ...none, value: DEFAULT_PROFILE, label: `${defaultProfile}(見つかりません)`, title: '' }, ...list, none]
  return [...list, { ...none, value: DEFAULT_PROFILE }]
}

/** The choice to show for a remembered value; what no longer exists falls back to the default. */
export function savedProfile(saved, options) {
  return options.some((o) => o.value === saved) ? saved : DEFAULT_PROFILE
}

/** How many file names a tooltip lists. */
const MAX_NAMES = 30

const count = (n) => Number(n ?? 0).toLocaleString('ja-JP')

/**
 * What goes with the question, one line each for the conversation and the changes, from what
 * the extension reported (api/attachments). { id, on, text, title, warn }: `on` says whether
 * it can be taken off (true) or put back (false); null when it can be neither. What keeps the
 * question from going (`info.problem`) is a line of its own, after them.
 */
export function attachLines(info) {
  if (!info) return []
  const lines = []
  const h = info.history
  if (h) {
    if (!h.on) lines.push({ id: 'history', on: false, text: '会話: 添えない', title: '会話の履歴を添えずに送ります', warn: false })
    else {
      const parts = [h.turns ? `会話 ${count(h.turns)} 件・${count(h.chars)} 字` : h.mode === 'delta' ? '会話: 前回から新しい分なし' : '会話: まだありません']
      if (h.omitted) parts.push(`古い ${count(h.omitted)} 件は省略`)
      if (h.summarized) parts.push('CLI の要約を含む')
      if (h.asFile) parts.push('ファイルで添付')
      lines.push({
        id: 'history',
        on: true,
        text: parts.join('・'),
        title: h.mode === 'delta' ? '前回送った後の会話だけを添えます' : 'このセッションの会話を、上限に収まるよう新しい順に添えます',
        warn: Boolean(h.omitted),
      })
    }
  }
  const d = info.diff
  if (d) {
    if (d.fixed) lines.push({ id: 'diff', on: null, text: '変更: 添えない(「指示を付けない」の間)', title: '', warn: false })
    else if (!d.on) lines.push({ id: 'diff', on: false, text: '変更: 添えない', title: '作業フォルダの変更(git diff)を添えずに送ります', warn: false })
    else if (!d.available) lines.push({ id: 'diff', on: true, text: `変更: 添えられません(${d.reason || '理由不明'})`, title: '', warn: true })
    else if (!d.files && !d.omitted && !d.held?.length) lines.push({ id: 'diff', on: true, text: '変更: 最後のコミットから変更なし', title: '', warn: false })
    else {
      const parts = [`変更 ${count(d.files)} ファイル・${count(d.chars)} 字`]
      if (d.truncated) parts.push(`切り詰め(全体 ${count(d.totalChars)} 字${d.atLeast ? '以上' : ''})`)
      if (d.held?.length) parts.push(`${d.held.length} ファイルは機密を含みうるため載せない`)
      lines.push({
        id: 'diff',
        on: true,
        text: parts.join('・'),
        title: [d.truncated ? '上限に収まらない部分は省きました。上限は M365_COPILOT_DIFF_MAX_CHARS で変えられます' : '', d.held?.length ? `載せないファイル: ${d.held.slice(0, MAX_NAMES).join('、')}${d.held.length > MAX_NAMES ? `、ほか ${d.held.length - MAX_NAMES} ファイル` : ''}` : '']
          .filter(Boolean)
          .join('\n'),
        warn: Boolean(d.truncated),
      })
    }
  }
  if (info.problem) lines.push({ id: 'problem', on: null, text: info.problem.split('\n')[0].replace(/[::]$/, ''), title: info.problem, warn: true })
  return lines
}

/** The hint in the empty question box: what an empty box asks, in the chosen mode. */
export function questionHint(option) {
  return option?.question ? `空のまま送ると「${option.question}」と頼みます。補足があれば書いてください(Ctrl+Enter で送信)…` : '質問を入力(Ctrl+Enter で送信。@docs/a.md でも添付)…'
}

/** A question put back into the box: after what is being written there, never over it. */
export function restoreDraft(draft, question) {
  return draft.trim() ? `${draft.replace(/\s+$/, '')}\n${question}` : question
}

/**
 * Where to scroll when a reply has arrived and the user was at the end of the thread: to the
 * end if the whole reply fits, else so that its first line is at the top.
 */
export function scrollTarget({ replyTop, viewport, total, margin = 12 }) {
  return Math.max(0, Math.min(replyTop - margin, total - viewport))
}

/** A file name for a reply, from the day and the question: 2026-01-02-設計の弱いところは.md */
export function saveName({ question, at, reply }) {
  const day = new Date(at)
  const two = (n) => String(n).padStart(2, '0')
  const date = `${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}`
  const line = question.normalize('NFC').split('\n').find((l) => /[\p{L}\p{N}]/u.test(l)) ?? ''
  // Letters and digits of any script, and what is safe between them in a file name.
  const words = line.replace(/[^\p{L}\p{N}\p{M}_.-]+/gu, '-').replace(/\.{2,}/g, '.')
  const trim = (text) => text.replace(/^[-._]+|[-._]+$/g, '')
  const slug = trim([...trim(words)].slice(0, 30).join('')) || '返答'
  return `${date}-${slug}.${/^```json\n[\s\S]*\n```$/.test(reply.trim()) ? 'json' : 'md'}`
}
