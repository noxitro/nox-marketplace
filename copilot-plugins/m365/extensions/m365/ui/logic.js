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
 */
export function settingChips({ newChat, plain, noLog, context, historyFile }) {
  const chips = []
  if (newChat) chips.push({ id: 'new-chat', label: '次は新しいチャット' })
  if (plain) chips.push({ id: 'plain', label: '指示を付けない' })
  if (noLog) chips.push({ id: 'no-log', label: '記録に残さない' })
  if (context === 'full') chips.push({ id: 'context', label: '会話の全体を添える' })
  if (context === 'none') chips.push({ id: 'context', label: '会話を添えない' })
  // Without a conversation there is no file either.
  if (historyFile && context !== 'none') chips.push({ id: 'history-file', label: '会話をファイルで添付' })
  return chips
}

/**
 * The choices of reply instructions as { value, label, title }. The default one is listed once,
 * marked as the default; without a default, "none" is the default.
 */
export function profileOptions({ defaultProfile, profiles }) {
  const option = (p, isDefault) => {
    const tags = [isDefault ? '既定' : '', p.json ? 'JSON' : '', p.newChat ? '毎回新しいチャット' : '', p.project ? 'リポジトリ' : ''].filter(Boolean)
    return { value: isDefault ? DEFAULT_PROFILE : p.name, label: `${p.name}${tags.length ? `(${tags.join('・')})` : ''}`, title: p.description || '' }
  }
  const byDefault = profiles.find((p) => p.name === defaultProfile)
  const others = profiles.filter((p) => p !== byDefault).map((p) => option(p, false))
  if (byDefault) return [option(byDefault, true), ...others, { value: '', label: 'なし', title: '' }]
  // A default that names no profile stays a choice of its own: sending with it says what is wrong.
  if (defaultProfile) return [{ value: DEFAULT_PROFILE, label: `${defaultProfile}(既定・見つかりません)`, title: '' }, ...others, { value: '', label: 'なし', title: '' }]
  return [{ value: DEFAULT_PROFILE, label: 'なし(既定)', title: '' }, ...others]
}

/** The choice to show for a remembered value; what no longer exists falls back to the default. */
export function savedProfile(saved, options) {
  return options.some((o) => o.value === saved) ? saved : DEFAULT_PROFILE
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

/** Whether the chat in the browser has had a question sent by hand: the next one continues it. */
export function manualStarted(entries) {
  return entries.some((e) => e.method === 'manual' && e.stage === 'done')
}

/** What the send button says: the method, and for sending by hand, whether a new chat opens. */
export function sendLabel({ method, newChat, started }) {
  if (method !== 'manual') return '送信'
  return newChat || !started ? 'コピーして M365 を開く' : 'コピー(続きとして貼る)'
}

/** What to do in Microsoft 365 Copilot with a question sent by hand, step by step. */
export function manualSteps({ newChat, opened, attachByHand = [] }) {
  const names = attachByHand.map((p) => p.split(/[\\/]/).pop())
  const steps = [
    newChat
      ? opened
        ? 'ブラウザーで開いた M365 Copilot の入力欄に貼り付けます(Ctrl+V)。'
        : '「M365 を開く」で M365 Copilot を開き、入力欄に貼り付けます(Ctrl+V)。'
      : 'M365 Copilot の、前に手で送ったチャットに貼り付けます(Ctrl+V)。前回からの差分だけを添えています。',
  ]
  if (names.length) steps.push(`${names.join('、')} を添付します(場所は下に出ています)。この画面からは添付しません。`)
  steps.push('送って、返答が出たら返答をコピーします。')
  steps.push('ここに戻って「返答を貼る」を押します。')
  return steps
}
